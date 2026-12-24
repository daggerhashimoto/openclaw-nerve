import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * A key of the keyboard, 18 high. It is a hint for the eye: the control it belongs to has its own
 * name and, where it matters, aria-keyshortcuts.
 */
export function Keycap({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cn('keycap', className)} aria-hidden="true">{children}</kbd>;
}
