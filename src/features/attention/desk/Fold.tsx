import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

interface FoldProps {
  id: string;
  /** "Later, 2". */
  label: ReactNode;
  children: ReactNode;
  /** Somebody else keeps whether it is open. */
  open?: boolean;
  onToggle?: () => void;
  /** Beside the label at the right end, such as Mark all seen. */
  end?: ReactNode;
  testId?: string;
  className?: string;
}

/** A line of 44 that opens to a list. Closed, nothing of the list is drawn. */
export function Fold({ id, label, children, open: given, onToggle, end, testId, className }: FoldProps) {
  const [own, setOwn] = useState(false);
  const open = given ?? own;
  return (
    <div className={cn('desk-fold', className)} data-testid={testId}>
      <div className="desk-fold-head">
        <button type="button" id={id} aria-expanded={open} aria-controls={open ? `${id}-list` : undefined} className="desk-fold-toggle" onClick={onToggle ?? (() => setOwn(!open))}>
          {label}
          <ChevronRight aria-hidden="true" className="desk-chevron" data-open={open || undefined} />
        </button>
        {end}
      </div>
      {open && <div id={`${id}-list`} className="desk-fold-list">{children}</div>}
    </div>
  );
}
