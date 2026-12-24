import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { BackNavigationContext } from '@/pwa/backNavigationContext';
import type { BackHandler, BackNavigator } from '@/pwa/backNavigation';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from './dialog';
import { InlineSelect } from './InlineSelect';

/** A navigator that records handlers and lets a test press back. */
function createRecordingNavigator() {
  const handlers: BackHandler[] = [];
  const navigator: BackNavigator = {
    attach: () => {},
    detach: () => {},
    register(onBack) {
      handlers.push(onBack);
      return () => {
        const index = handlers.indexOf(onBack);
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    handlerCount: () => handlers.length,
  };
  const pressBack = () => {
    act(() => {
      handlers[handlers.length - 1]?.();
    });
  };
  return { navigator, pressBack };
}

function withNavigator(navigator: BackNavigator, children: ReactNode) {
  return <BackNavigationContext.Provider value={navigator}>{children}</BackNavigationContext.Provider>;
}

function Body() {
  return (
    <DialogContent>
      <DialogTitle>Title</DialogTitle>
      <DialogDescription>Body</DialogDescription>
    </DialogContent>
  );
}

describe('DialogContent safe areas', () => {
  it('centers and caps its width between both horizontal insets', () => {
    const { navigator } = createRecordingNavigator();

    render(withNavigator(navigator, (
      <Dialog open onOpenChange={() => {}}>
        <Body />
      </Dialog>
    )));

    const content = screen.getByRole('dialog');
    expect(content.className).toContain(
      'left-[calc(50%_+_(env(safe-area-inset-left,0px)_-_env(safe-area-inset-right,0px))_/_2)]',
    );
    expect(content.className).toContain(
      'max-w-[calc(100%-2rem-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px))]',
    );
    // Vertical centering keeps using both vertical insets.
    expect(content.className).toContain(
      'top-[calc(50%_+_(env(safe-area-inset-top,0px)_-_env(safe-area-inset-bottom,0px))_/_2)]',
    );
  });
});

describe('Dialog Escape', () => {
  it('closes a picker open inside the dialog first, and the dialog on the next Escape', () => {
    // jsdom has no scrollIntoView; the open list scrolls its highlighted option into view.
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    onTestFinished(() => {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    });
    const onOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Spawn</DialogTitle>
          <DialogDescription>Body</DialogDescription>
          <InlineSelect
            ariaLabel="Model"
            value="a"
            onChange={() => {}}
            options={[{ value: 'a', label: 'Model A' }, { value: 'b', label: 'Model B' }]}
          />
        </DialogContent>
      </Dialog>,
    );
    const picker = screen.getByRole('button', { name: 'Model' });
    picker.focus();
    fireEvent.keyDown(picker, { key: 'ArrowDown' });
    expect(picker).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(picker, { key: 'Escape' });
    expect(picker).toHaveAttribute('aria-expanded', 'false');
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(picker, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('gives the close button a 44px mobile touch target', () => {
    render(
      <Dialog open onOpenChange={vi.fn()}>
        <DialogContent>
          <DialogTitle>Info</DialogTitle>
          <DialogDescription>Details</DialogDescription>
        </DialogContent>
      </Dialog>,
    );

    const closeBtn = screen.getByRole('button', { name: 'Close' });
    expect(closeBtn.className).toContain('min-h-[44px]');
    expect(closeBtn.className).toContain('min-w-[44px]');
  });
});

describe('Dialog back handling', () => {
  it('registers no back handler while a controlled dialog is closed', () => {
    const { navigator } = createRecordingNavigator();
    const onOpenChange = vi.fn();

    // A parent such as HideRowsDialog renders DialogContent inside a closed root.
    const { rerender } = render(withNavigator(navigator, (
      <Dialog open={false} onOpenChange={onOpenChange}>
        <Body />
      </Dialog>
    )));
    expect(navigator.handlerCount()).toBe(0);

    rerender(withNavigator(navigator, (
      <Dialog open onOpenChange={onOpenChange}>
        <Body />
      </Dialog>
    )));
    expect(navigator.handlerCount()).toBe(1);

    rerender(withNavigator(navigator, (
      <Dialog open={false} onOpenChange={onOpenChange}>
        <Body />
      </Dialog>
    )));
    expect(navigator.handlerCount()).toBe(0);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('closes a controlled dialog through onOpenChange on back', () => {
    const { navigator, pressBack } = createRecordingNavigator();
    const onOpenChange = vi.fn();

    function Controlled() {
      const [open, setOpen] = useState(true);
      return (
        <Dialog
          open={open}
          onOpenChange={(next) => {
            onOpenChange(next);
            setOpen(next);
          }}
        >
          <Body />
        </Dialog>
      );
    }

    render(withNavigator(navigator, <Controlled />));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(1);

    pressBack();

    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(0);
  });

  it('opens and closes an uncontrolled dialog, and back closes it', () => {
    const { navigator, pressBack } = createRecordingNavigator();
    const onOpenChange = vi.fn();

    render(withNavigator(navigator, (
      <Dialog onOpenChange={onOpenChange}>
        <DialogTrigger>Open</DialogTrigger>
        <Body />
      </Dialog>
    )));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(navigator.handlerCount()).toBe(1);

    pressBack();

    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(0);
  });

  it('starts an uncontrolled dialog from defaultOpen', () => {
    const { navigator, pressBack } = createRecordingNavigator();

    render(withNavigator(navigator, (
      <Dialog defaultOpen>
        <Body />
      </Dialog>
    )));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(1);

    pressBack();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(navigator.handlerCount()).toBe(0);
  });

  it('does not take back for a controlled dialog nothing can close', () => {
    const { navigator } = createRecordingNavigator();

    render(withNavigator(navigator, (
      <Dialog open>
        <Body />
      </Dialog>
    )));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // Without onOpenChange a back press could not close it, so back is left alone.
    expect(navigator.handlerCount()).toBe(0);
  });

  it('gives the focus back to what opened it, also without a trigger', async () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open it</button>
          <Dialog open={open} onOpenChange={setOpen}><Body /></Dialog>
        </>
      );
    }
    render(<Host />);
    const button = screen.getByRole('button', { name: 'Open it' });
    button.focus();
    fireEvent.click(button);
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(button).toHaveFocus());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
