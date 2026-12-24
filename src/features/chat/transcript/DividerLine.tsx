import type { ReactNode, Ref } from 'react';
import { cn } from '@/lib/utils';

/** Words at 13 with a rule after them: a day, what is new, the way to older messages. */
export function DividerLine({ label, children, day = false, under = false, alert = false, title, ref }: {
  label?: string;
  children?: ReactNode;
  /** It stands above a turn, over the whole column. */
  day?: boolean;
  /** Another turn stands above it, so it begins with a rule. */
  under?: boolean;
  alert?: boolean;
  title?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={ref} className={cn('divider-line', day && 'is-day', under && 'is-under')} role={alert ? 'alert' : 'separator'} aria-label={alert ? undefined : label} title={title}>
      <span>{children ?? label}</span>
    </div>
  );
}
