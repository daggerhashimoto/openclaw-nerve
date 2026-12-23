import * as React from 'react';
import { LoaderCircle } from 'lucide-react';
import { Slot } from 'radix-ui';

import { cn } from '@/lib/utils';
import { Keycap } from './Keycap';

export type ButtonVariant = 'main' | 'outline' | 'quiet' | 'danger';
export type ButtonSize = 'default' | 'row' | 'small';

export interface ButtonProps extends React.ComponentProps<'button'> {
  /** main: solid blue, one on the screen at a time. outline: every other button. quiet: no line. danger: outlined, red words. */
  variant?: ButtonVariant;
  /** 36 high, 32 in rows, 28 where there is no room. Touch screens get 44. */
  size?: ButtonSize;
  /** The key that presses it, drawn as a keycap at the end: "↵", "⌘S". Say it in the title or label too when it matters. */
  keycap?: string;
  /** It is at work: a turning mark in place of the words, the same width, and presses do nothing. */
  busy?: boolean;
  /** Draw the look on the child instead, for a link that is a button. */
  asChild?: boolean;
}

export function Button({
  className,
  variant = 'outline',
  size = 'default',
  keycap,
  busy = false,
  asChild = false,
  type,
  onClick,
  children,
  ...props
}: ButtonProps) {
  const look = {
    'data-slot': 'button',
    'data-variant': variant,
    'data-size': size,
    className: cn('btn', className),
  };

  if (asChild) return <Slot.Root {...look} onClick={onClick} {...props}>{children}</Slot.Root>;

  return (
    <button
      type={type ?? 'button'}
      {...look}
      {...props}
      aria-busy={busy || undefined}
      aria-disabled={busy || props['aria-disabled'] || undefined}
      onClick={(event) => {
        // aria-disabled keeps the focus where it is; a busy button must not act or submit either
        if (busy || props['aria-disabled'] === true || props['aria-disabled'] === 'true') {
          event.preventDefault();
          return;
        }
        onClick?.(event);
      }}
    >
      {busy ? (
        <>
          <span className="btn-face">
            {children}
            {keycap && <Keycap>{keycap}</Keycap>}
          </span>
          <span className="btn-busy">
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          </span>
        </>
      ) : (
        <>
          {children}
          {keycap && <Keycap>{keycap}</Keycap>}
        </>
      )}
    </button>
  );
}
