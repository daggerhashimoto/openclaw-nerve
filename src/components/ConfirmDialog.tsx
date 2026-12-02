import { useEffect, useCallback, useRef } from 'react';
import { buttonVariants } from '@/components/ui/button';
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

  // Android hardware back cancels the confirmation instead of leaving the app.
  useBackHandler(open, onCancel);

  // Escape cancels and is used up here: Settings behind the confirm stays open, and the app's own
  // Escape (which stops a running reply) stands down.
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    onCancel();
  }, [onCancel]);

  const handleTabKey = useCallback((e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !dialogRef.current) return;

    const focusableElements = dialogRef.current.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];

    if (e.shiftKey && document.activeElement === firstElement) {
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

  if (!open) return null;

  return (
    <>
      <div className="fixed inset-0 z-50 bg-background/80" role="presentation" onClick={onCancel} />
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-message"
        className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] min-w-[320px] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[3px] border border-border bg-popover p-5 nerve-menu-shadow"
      >
        <div className="mb-5">
          <h3 id="confirm-dialog-title" className="text-[1rem] font-semibold text-foreground">{title}</h3>
          <p id="confirm-dialog-message" className="mt-1 max-w-[52ch] text-[0.867rem] leading-6 text-muted-foreground">{message}</p>
        </div>
        <div className="flex justify-end gap-2">
          <button
            ref={cancelButtonRef}
            type="button"
            onClick={onCancel}
            disabled={busy}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            {cancelLabel}
          </button>
          {alternateLabel && onAlternate && (
            <button
              type="button"
              onClick={onAlternate}
              disabled={busy}
              className={buttonVariants({ variant: 'secondary', size: 'sm' })}
            >
              {alternateLabel}
            </button>
          )}
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={buttonVariants({ variant: variant === 'danger' ? 'destructive' : 'default', size: 'sm' })}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </>
  );
}
