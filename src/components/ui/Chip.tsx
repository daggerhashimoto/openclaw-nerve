import type { ComponentProps, ReactNode } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

interface ChipButtonProps extends ComponentProps<'button'> {
  /** On or off, for a chip that is a choice. Leave it out for one that only acts. */
  picked?: boolean;
  /** An empty place for something new, such as "label". */
  dashed?: boolean;
}

/** A chip that is pressed: High, a filter, or a dashed one that adds. 28 high. */
export function ChipButton({ picked, dashed, className, type, ...props }: ChipButtonProps) {
  return (
    <button
      type={type ?? 'button'}
      className={cn('chip reach', className)}
      aria-pressed={picked}
      data-dashed={dashed ? '' : undefined}
      {...props}
    />
  );
}

interface ChipProps extends Omit<ComponentProps<'span'>, 'children'> {
  children: ReactNode;
  picked?: boolean;
  /** Adds a cross that takes the chip away. `removeLabel` names it: "Remove launch". */
  onRemove?: () => void;
  removeLabel?: string;
}

/** A chip that only shows something, such as a label on a task or a file to be sent. */
export function Chip({ children, picked, onRemove, removeLabel, className, ...props }: ChipProps) {
  return (
    <span className={cn('chip', className)} data-picked={picked ? '' : undefined} {...props}>
      {children}
      {onRemove && (
        <button type="button" className="chip-remove reach" aria-label={removeLabel ?? 'Remove'} title={removeLabel ?? 'Remove'} onClick={onRemove}>
          <X aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
