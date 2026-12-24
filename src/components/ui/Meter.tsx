import { cn } from '@/lib/utils';

/** info: how much of something. operator: running short. red: nearly gone. ran: a share, without a state. */
export type MeterTone = 'info' | 'operator' | 'red' | 'ran';

interface MeterProps {
  /** 0 to 100. More or less is drawn as the nearer end. */
  percent: number;
  tone?: MeterTone;
  /** What it measures. Without it the line is hidden from screen readers: the words beside it say the number. */
  label?: string;
  className?: string;
}

const FILL: Record<MeterTone, string> = { info: 'bg-info', operator: 'bg-operator', red: 'bg-red', ran: 'bg-muted-foreground' };

/** How full something is: a line of 3 with a part of it filled. The number stands beside it in words. */
export function Meter({ percent, tone = 'info', label, className }: MeterProps) {
  const part = Math.min(100, Math.max(0, percent));
  return (
    <div
      className={cn('meter', className)}
      {...(label
        ? { role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(part) }
        : { 'aria-hidden': true })}
    >
      <span className={FILL[tone]} style={{ width: `${part}%` }} />
    </div>
  );
}
