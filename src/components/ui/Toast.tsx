import type { ToastControl } from '@/hooks/useToast';
import { cn } from '@/lib/utils';
import { WordButton } from './WordButton';

/**
 * The place of a toast: 20 above the lower edge of the positioned element around it, in its middle.
 * Render it always, also without a toast, so screen readers hear a message when it comes.
 */
export function Toast({ control, className }: { control: ToastControl; className?: string }) {
  const { toast, undo, hold } = control;
  return (
    <div className={cn('toast-place', className)}>
      {toast && (
        <div
          key={toast.id}
          className="toast surface-float type-text text-heading"
          onPointerEnter={() => hold('pointer', true)}
          onPointerLeave={() => hold('pointer', false)}
          onFocus={() => hold('focus', true)}
          onBlur={() => hold('focus', false)}
        >
          <span aria-hidden="true">{toast.text}</span>
          {toast.undo && <WordButton onClick={undo}>{toast.undoLabel ?? 'Undo'}</WordButton>}
        </div>
      )}
      <div role="status" aria-live="polite" className="sr-only">
        {toast && (
          <span key={toast.id}>
            {toast.text}
            {toast.undo && ` ${toast.undoLabel ?? 'Undo'} is offered for a few seconds.`}
          </span>
        )}
      </div>
    </div>
  );
}
