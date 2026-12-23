import { cn } from '@/lib/utils';

/**
 * done: grey. now: blue, and it pulses. needs: orange. failed: red. next: hollow, still to come.
 * stopped: hollow, somebody stopped it. steered: light, a message put into a running reply.
 * nothing: hollow, nothing came of it: the result stayed where it was.
 * picked: the pale blue of the open tab. mark: a list mark.
 */
export type DiamondState = 'done' | 'now' | 'needs' | 'failed' | 'next' | 'stopped' | 'steered' | 'nothing' | 'picked' | 'mark';

interface DiamondProps {
  state?: DiamondState;
  /** 7 for steps and tabs, 5 as a list mark. */
  size?: 7 | 5;
  /** The current step pulses. Where many show at once, keep them still. */
  still?: boolean;
  label?: string;
  className?: string;
}

/** A square turned by 45 degrees. */
export function Diamond({ state = 'done', size = 7, still = false, label, className }: DiamondProps) {
  return (
    <span
      className={cn('diamond', state === 'now' && !still && 'diamond-pulse', className)}
      data-state={state}
      data-size={size === 5 ? 5 : undefined}
      {...(label
        ? { role: 'img', 'aria-label': label, title: label }
        : { 'aria-hidden': true })}
    />
  );
}

/**
 * The node where a column's rule meets a rule that crosses it. Put it in the positioned element
 * that owns the crossing and place its middle with `style` or classes: `left`/`top` of 0 or 100%.
 */
export function RuleNode({ className, style }: { className?: string; style?: React.CSSProperties }) {
  return <span className={cn('rule-node', className)} style={style} aria-hidden="true" />;
}
