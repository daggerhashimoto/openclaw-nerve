import { useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { useBackHandler } from '@/hooks/useBackHandler';

/** Props for {@link ConfirmDialog}. */
interface ConfirmDialogProps {
  /** Whether the dialog is visible. */
  open: boolean;
  /** Dialog heading text. */
  title: string;
  /** Descriptive body text shown below the title. */
  message: string;
  /** Label for the confirm button. @default "Confirm" */
  confirmLabel?: string;
  /** Label for the cancel button. @default "Cancel" */
  cancelLabel?: string;
  /** Called when the user confirms the action. */
  onConfirm: () => void;
  /** Called when the user cancels (button click, Escape, or backdrop click). */
  onCancel: () => void;
  /** Label for a third button between Cancel and the confirm button, such as Discard beside Save. */
  alternateLabel?: string;
  /** Called when the user picks the third button. */
  onAlternate?: () => void;
  /** Disables the buttons while the action runs. */
  busy?: boolean;
  /** Visual style: `danger` shows a red confirm button. @default "default" */
  variant?: 'danger' | 'warning' | 'default';
}

/**
 * Modal confirmation dialog with keyboard support (Enter to confirm, Escape to cancel)
 * and a focus-trapped overlay. Used for destructive or important actions in the Nerve UI.
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  onConfirm,
  onCancel,
  alternateLabel,
  onAlternate,
  busy = false,
  variant = 'default',
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCancelRef = useRef(onCancel);
  const busyRef = useRef(busy);

  useLayoutEffect(() => {
    onCancelRef.current = onCancel;
    busyRef.current = busy;
  }, [onCancel, busy]);

  const handleCancel = useCallback(() => {
    if (busyRef.current) return;
    onCancelRef.current();
  }, []);

  // Android hardware back cancels the confirmation instead of leaving the app.
  useBackHandler(open, handleCancel);

  // Escape cancels and is used up here: Settings behind the confirm stays open, and the app's own
  // Escape (which stops a running reply) stands down.
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    if (busyRef.current) return;
    onCancelRef.current();
  }, []);

  const handleTabKey = useCallback((e: KeyboardEvent) => {
    const dialog = dialogRef.current;
    if (e.key !== 'Tab' || !dialog) return;

    const focusableElements = dialog.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
    );

    // While the action runs every control is disabled: Tab has nowhere to go inside, so it stays on the dialog.
    if (focusableElements.length === 0) {
      e.preventDefault();
      dialog.focus();
      return;
    }

    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];

    // Focus parked on the dialog itself (while busy) counts as being before the first control.
    if (e.shiftKey && (document.activeElement === firstElement || document.activeElement === dialog)) {
      e.preventDefault();
      lastElement?.focus();
    } else if (!e.shiftKey && document.activeElement === lastElement) {
      e.preventDefault();
      firstElement?.focus();
    }
  }, []);

  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement as HTMLElement;
      // Capture phase: the confirm sits on top, so it hears Escape before a drawer it opened from.
      document.addEventListener('keydown', handleKeyDown, true);
      document.addEventListener('keydown', handleTabKey);
      cancelButtonRef.current?.focus();
      return () => {
        document.removeEventListener('keydown', handleKeyDown, true);
        document.removeEventListener('keydown', handleTabKey);
        previousFocusRef.current?.focus();
      };
    }
  }, [open, handleKeyDown, handleTabKey]);

  // The buttons go disabled while the action runs, and a focused one stops being a place for focus (browsers
  // differ on where it lands), so park focus on the dialog itself. Declared after the effect above, which
  // focuses Cancel when the dialog opens already busy.
  useEffect(() => {
    if (open && busy) dialogRef.current?.focus();
  }, [open, busy]);

  if (!open) return null;

  return (
    <>
      <div className="fixed inset-0 z-50 bg-background/80" role="presentation" onClick={handleCancel} />
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-message"
        tabIndex={-1}
        className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] min-w-[min(21.3333rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto surface-float p-[1.333rem] outline-none"
      >
        <div className="mb-[1.3333rem]">
          <h3 id="confirm-dialog-title" className="type-title">{title}</h3>
          <p id="confirm-dialog-message" className="type-text mt-[0.2667rem] max-w-[52ch] text-muted-foreground">{message}</p>
        </div>
        <div className="flex flex-wrap justify-end gap-[0.5333rem]">
          <Button ref={cancelButtonRef} size="row" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          {alternateLabel && onAlternate && (
            <Button size="row" onClick={onAlternate} disabled={busy}>
              {alternateLabel}
            </Button>
          )}
          <Button variant={variant === 'danger' ? 'danger' : 'main'} size="row" onClick={onConfirm} disabled={busy} busy={busy}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </>
  );
}
