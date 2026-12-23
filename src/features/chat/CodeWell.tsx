import type { ReactNode } from 'react';
import './well.css';

interface CodeWellProps {
  /** A path, or the language. */
  title?: ReactNode;
  /** At the right of the head: counts, or what one can do with it. */
  side?: ReactNode;
  /** What screen readers call it. */
  label?: string;
  /** Lines, each a `well-line`. */
  children: ReactNode;
}

/** The dark block a diff or a file stands in, in every theme: a head of 34 and lines of 22. */
export function CodeWell({ title, side, label, children }: CodeWellProps) {
  return (
    <div className="well surface-code" role="group" aria-label={label}>
      {(title || side) && (
        <div className="well-head">
          <span className="min-w-0 flex-1 truncate" title={typeof title === 'string' ? title : undefined}>{title}</span>
          {side && <span className="well-side">{side}</span>}
        </div>
      )}
      {/* The lines scroll sideways, so the keyboard has to reach them */}
      <pre className="well-lines" tabIndex={0} aria-label={label}>{children}</pre>
    </div>
  );
}
