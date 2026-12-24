import type { ComponentProps, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

interface ToolButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  icon?: LucideIcon;
  /** What it does. Always its accessible name and, for a bare icon, its tooltip. */
  label: string;
  /** Words beside the icon: `true` shows the label, or give shorter ones. */
  word?: boolean | ReactNode;
  /** For a tool that stays on. */
  pressed?: boolean;
}

/** An icon of 14 in a square of 32, or an icon and a word. Muted, and in heading color under the pointer. */
export function ToolButton({ icon: Icon, label, word, pressed, className, title, type, ...props }: ToolButtonProps) {
  const words = word === true ? label : word;
  return (
    <button
      type={type ?? 'button'}
      className={cn('tool', className)}
      data-word={words ? '' : undefined}
      aria-label={words === label ? undefined : label}
      aria-pressed={pressed}
      title={title ?? (words ? undefined : label)}
      {...props}
    >
      {Icon && <Icon aria-hidden="true" />}
      {words}
    </button>
  );
}
