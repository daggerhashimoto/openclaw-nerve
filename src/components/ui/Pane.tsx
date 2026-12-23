import { cn } from '@/lib/utils';
import type { PaneState } from '@/lib/paneState';
import { Lamp } from './Lamp';

interface PaneProps {
  state: PaneState;
  /** There is one size now, 8 by 12. */
  size?: 'default' | 'sm';
  label?: string;
  /** Agents have no color of their own any more; the key shows who it is. */
  hue?: string;
  className?: string;
}

/** The lamp under its older name and props. New code uses Lamp; this goes with its last user. */
export function Pane({ state, label, className }: PaneProps) {
  return <Lamp state={state} label={label} className={cn('pane', className)} />;
}
