import type { PaneActivity, PaneState } from '@/lib/paneState';
import { Pane } from './Pane';

interface MorphPaneProps {
  state: PaneState;
  /** What the work is. The words beside the lamp say it; the lamp itself does not change shape. */
  activity: PaneActivity | null;
  toolSeq?: number;
  tokens: number;
  label?: string;
  hue?: string;
}

/**
 * The lamp of the agents column and the Desk, which used to change its shape with the work. It is
 * the plain, still lamp now. New code uses Lamp; this goes with its last user.
 */
export function MorphPane({ state, activity, label }: MorphPaneProps) {
  return (
    <span
      className="pane-morph inline-flex flex-none"
      data-state={state}
      data-activity={state === 'live' ? activity ?? undefined : undefined}
      {...(label
        ? { role: 'img', 'aria-label': label, title: label }
        : { 'aria-hidden': true })}
    >
      <Pane state={state} className="pane-body" />
    </span>
  );
}
