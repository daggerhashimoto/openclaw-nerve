import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

interface BoxRowProps {
  /** Stands in the first column: a lamp, a diamond, an agent's key. */
  mark?: ReactNode;
  children: ReactNode;
  /** At the right end: words and buttons. */
  actions?: ReactNode;
  tone?: 'waiting' | 'failed';
  /** How screen readers hear it: at once for what went wrong, in turn for the rest. */
  role?: 'status' | 'alert';
  /** 48 high, or 44 for a question that was folded. Without it as high as its words at 13. */
  size?: 44 | 48;
  label?: string;
  /** What its buttons act on (see lib/freshPress). */
  stands?: string;
  className?: string;
}

/** One line of the message box above the field, with a rule below it. */
export function BoxRow({ mark, children, actions, tone, role, size, label, stands, className }: BoxRowProps) {
  return (
    <div className={cn('box-row', className)} data-size={size} data-tone={tone} data-stands={stands} role={label ? 'group' : undefined} aria-label={label}>
      <span className="box-mark">{mark}</span>
      <div className="box-row-words" role={role}>{children}</div>
      {actions && <div className="box-row-actions">{actions}</div>}
    </div>
  );
}
