import type { ComponentProps } from 'react';
import { Slot } from 'radix-ui';
import { cn } from '@/lib/utils';

interface WordButtonProps extends ComponentProps<'button'> {
  /** muted: Deny, Open, Skip, Undo. info: a blue link. ink: heading color. failed: red. */
  tone?: 'muted' | 'info' | 'ink' | 'failed';
  /** Draw the look on the child instead, for a real link. */
  asChild?: boolean;
}

/** A word that acts: underlined, 4 below the letters. It takes the size and face of the text around it. */
export function WordButton({ tone = 'muted', asChild = false, className, type, ...props }: WordButtonProps) {
  const look = { className: cn('word reach', className), 'data-tone': tone === 'muted' ? undefined : tone };
  if (asChild) return <Slot.Root {...look} {...props} />;
  return <button type={type ?? 'button'} {...look} {...props} />;
}
