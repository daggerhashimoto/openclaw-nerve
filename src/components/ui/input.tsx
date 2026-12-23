import * as React from 'react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

export interface InputProps extends Omit<React.ComponentProps<'input'>, 'size'> {
  /** 32 high, or 36. Touch screens get 44. */
  size?: 32 | 36;
  /** An icon of 14 before the text, such as Search. */
  icon?: LucideIcon;
  /** What stands at the right end inside the frame: a count, a tool, a word. */
  end?: React.ReactNode;
  /** Something is wrong with it: the line is red. Say what in words that aria-describedby names. */
  invalid?: boolean;
  /** Mono, for a path, a command or an expression. */
  mono?: boolean;
}

/** A field. Its line is blue while the cursor is inside, and that is its focus mark. */
export function Input({ className, size = 32, icon: Icon, end, invalid, mono, disabled, ...props }: InputProps) {
  const wrong = invalid || props['aria-invalid'] === true || props['aria-invalid'] === 'true';
  const face = mono ? 'mono' : undefined;

  if (!Icon && !end) {
    return (
      <input
        data-slot="input"
        className={cn('field', className)}
        data-size={size}
        data-face={face}
        disabled={disabled}
        {...props}
        aria-invalid={wrong || undefined}
      />
    );
  }

  return (
    <div
      className={cn('field cursor-text', className)}
      data-size={size}
      data-face={face}
      data-invalid={wrong ? '' : undefined}
      data-disabled={disabled ? '' : undefined}
      onPointerDown={(event) => {
        // The icon and the gaps belong to the field: a press there puts the cursor in it
        if (event.target instanceof Element && event.target.closest('input, button, a')) return;
        event.preventDefault();
        event.currentTarget.querySelector('input')?.focus();
      }}
    >
      {Icon && <Icon aria-hidden="true" />}
      <input data-slot="input" className="field-text" disabled={disabled} {...props} aria-invalid={wrong || undefined} />
      {end}
    </div>
  );
}

export interface TextBoxProps extends React.ComponentProps<'textarea'> {
  invalid?: boolean;
}

/** A box to write in: reading size, on a plate of its own. */
export function TextBox({ className, invalid, ...props }: TextBoxProps) {
  const wrong = invalid || props['aria-invalid'] === true || props['aria-invalid'] === 'true';
  return <textarea data-slot="textbox" className={cn('field-box', className)} rows={3} {...props} aria-invalid={wrong || undefined} />;
}
