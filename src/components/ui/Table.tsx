import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

/**
 * A table: 13 on 20, cells 10 by 14, rules between rows. It scrolls sideways inside its own frame.
 * Use plain thead, tbody, tr, th and td inside; `data-number` on a cell sets a figure in mono at
 * the right.
 */
export function Table({ className, children, ...props }: ComponentProps<'table'>) {
  return (
    <div className="table-frame">
      <table className={cn('table', className)} {...props}>{children}</table>
    </div>
  );
}
