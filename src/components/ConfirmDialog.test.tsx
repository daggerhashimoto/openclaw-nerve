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

  describe('keyboard focus while the action runs', () => {
    /** Presses Tab on the document; false means the dialog took the key and kept the browser from moving focus. */
    const pressTab = (shiftKey = false) => fireEvent.keyDown(document, { key: 'Tab', shiftKey });

    function renderRerenderable(props: Partial<React.ComponentProps<typeof ConfirmDialog>> = {}) {
      // One set of handlers for every render, as a parent that memoises them has: a new onCancel would re-run
      // the dialog's open effect, which focuses Cancel again.
      const handlers = { onConfirm: vi.fn(), onCancel: vi.fn(), onAlternate: vi.fn() };
      const element = (extra: Partial<React.ComponentProps<typeof ConfirmDialog>>) => (
        <ConfirmDialog
          open
          title="Unsaved changes"
          message="notes.md has unsaved changes."
          confirmLabel="Save"
          alternateLabel="Discard"
          {...handlers}
          {...props}
          {...extra}
        />
      );
      const view = render(element({}));
      return { rerender: (extra: Partial<React.ComponentProps<typeof ConfirmDialog>>) => view.rerender(element(extra)) };
    }

    it('moves focus to the dialog when the action starts, instead of leaving it on a button that just went disabled', () => {
      const { rerender } = renderRerenderable();
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

      rerender({ busy: true });

      expect(screen.getByRole('alertdialog')).toHaveFocus();
    });

    it('keeps Tab and Shift+Tab on the dialog while every button is disabled', () => {
      renderRerenderable({ busy: true });
      const dialog = screen.getByRole('alertdialog');

      expect(pressTab()).toBe(false);
      expect(dialog).toHaveFocus();
      expect(pressTab(true)).toBe(false);
      expect(dialog).toHaveFocus();
    });

    it('keeps Tab on the dialog even when focus has already fallen to the page', () => {
      renderRerenderable({ busy: true });
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.body).toHaveFocus();

      expect(pressTab()).toBe(false);

      expect(screen.getByRole('alertdialog')).toHaveFocus();
    });

    it('cycles through the buttons again once the action ends', () => {
      const { rerender } = renderRerenderable({ busy: true });
      rerender({ busy: false });
      const [cancel, , save] = screen.getAllByRole('button');

      // Focus is parked on the dialog: Shift+Tab goes to the last button, and Tab is left to the browser.
      expect(pressTab(true)).toBe(false);
      expect(save).toHaveFocus();

      // From the last button Tab wraps to the first, as before.
      expect(pressTab()).toBe(false);
      expect(cancel).toHaveFocus();

      // From the first button Shift+Tab wraps to the last.
      expect(pressTab(true)).toBe(false);
      expect(save).toHaveFocus();
    });

    it('leaves Tab to the browser from the dialog itself once the action ends, so it reaches the first button', () => {
      const { rerender } = renderRerenderable({ busy: true });
      rerender({ busy: false });
      expect(screen.getByRole('alertdialog')).toHaveFocus();

      expect(pressTab()).toBe(true);
    });

    it('keeps focus on the dialog and blocks Escape/backdrop cancel while busy even if onCancel changes identity', () => {
      const trigger = document.createElement('button');
      document.body.appendChild(trigger);
      trigger.focus();

      const firstCancel = vi.fn();
      const secondCancel = vi.fn();
      const { rerender, unmount } = render(
        <ConfirmDialog
          open
          title="Unsaved changes"
          message="notes.md has unsaved changes."
          confirmLabel="Save"
          onConfirm={vi.fn()}
          onCancel={firstCancel}
          busy={false}
        />,
      );

      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

      rerender(
        <ConfirmDialog
          open
          title="Unsaved changes"
          message="notes.md has unsaved changes."
          confirmLabel="Saving..."
          onConfirm={vi.fn()}
          onCancel={secondCancel}
          busy={true}
        />,
      );

      expect(screen.getByRole('alertdialog')).toHaveFocus();

      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      document.dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true);
      expect(secondCancel).not.toHaveBeenCalled();

      const backdrop = screen.getByRole('presentation');
      fireEvent.click(backdrop);
      expect(secondCancel).not.toHaveBeenCalled();

      rerender(
        <ConfirmDialog
          open={false}
          title="Unsaved changes"
          message="notes.md has unsaved changes."
          confirmLabel="Save"
          onConfirm={vi.fn()}
          onCancel={secondCancel}
          busy={false}
        />,
      );

      expect(trigger).toHaveFocus();
      unmount();
      trigger.remove();
    });
  });
});
