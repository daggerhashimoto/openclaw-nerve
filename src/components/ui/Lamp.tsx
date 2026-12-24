import { cn } from '@/lib/utils';
import type { PaneState } from '@/lib/paneState';

/** The lamp's states: what paneStateFor says, and `ran` for something that ended well and is listed. */
export type LampState = PaneState | 'ran';

interface LampProps {
  /** live: works. operator: waits for you. error: failed. ran: grey. off: hollow, at rest. */
  state: LampState;
  /** Its name for screen readers and its tooltip, when no words beside it say the state. */
  label?: string;
  className?: string;
}

/** The state marker, 8 by 12. Color is never the only sign: words stand beside it, or it has a label. */
export function Lamp({ state, label, className }: LampProps) {
  return (
    <span
      className={cn('lamp', className)}
      data-state={state}
      {...(label
        ? { role: 'img', 'aria-label': label, title: label }
        : { 'aria-hidden': true })}
    />
  );
}
